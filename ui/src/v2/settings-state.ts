import { useSyncExternalStore } from "react"

import { UNDO_HOLD_MS } from "~/kit/hold"
import type { Account, Device, ThisComputer } from "~/model"
import { useHeld, type Held } from "~/v2/held"

const SETTINGS_HOLD_PREFIX = "settings:"

export const settingsHoldId = (kind: string, key = ""): string => (key ? `${SETTINGS_HOLD_PREFIX}${kind}:${key}` : `${SETTINGS_HOLD_PREFIX}${kind}`)

export function holdShownInline(id: string, section: string): boolean {
  if (section === "account") return id === settingsHoldId("unlink-github")
  if (section === "computers") return id.startsWith(`${SETTINGS_HOLD_PREFIX}forget-device:`) || id.startsWith(`${SETTINGS_HOLD_PREFIX}forget-computer:`)
  if (section === "agents") return id.startsWith(`${SETTINGS_HOLD_PREFIX}hook-remove:`)
  return false
}

export const DAY_MS = 86_400_000
const RENEW_WITHIN_MS = 14 * DAY_MS

export const deviceDue = (until: number, now = Date.now()): boolean => until - now < RENEW_WITHIN_MS

export const runnerOf = (devices: readonly Device[], d: Device): Device | null => devices.find((x) => x.as === "computer" && x.app === d.id) ?? null

export function dueDevices(devices: readonly Device[], now = Date.now()): { rows: number; ids: string[] } {
  let rows = 0
  const ids: string[] = []
  for (const d of devices) {
    if (d.app && devices.some((x) => x.id === d.app)) continue
    const runner = runnerOf(devices, d)
    const renew = [d, runner].flatMap((x) => (x && deviceDue(x.until, now) ? [x.id] : []))
    if (renew.length) {
      rows += 1
      ids.push(...renew)
    }
  }
  return { rows, ids }
}

type Hook = ThisComputer["hooks"][number]

export const outdatedHooks = (hooks: readonly Hook[]): Hook[] => hooks.filter((h) => h.state === "outdated" || h.state === "partial")

export interface SettingsBadges {
  computers: number
  agents: number
  about: number
}

export function settingsBadges(account: Account | null, computer: ThisComputer | null, now = Date.now()): SettingsBadges {
  const computers = dueDevices(account?.devices ?? [], now).rows
  const agents = outdatedHooks(computer?.hooks ?? []).length
  const update = account?.update
  const about = update && (update.ready || update.state === "available") ? 1 : 0
  return { computers, agents, about }
}

export interface SettingsUndo {
  id: number
  label: string
  until: number
  ms: number
}

interface UndoEntry extends SettingsUndo {
  revert: () => void
  timer: ReturnType<typeof setTimeout>
}

let seq = 0
let entry: UndoEntry | null = null
let shown: SettingsUndo | null = null
const undoListeners = new Set<() => void>()

function emitUndo(): void {
  shown = entry ? { id: entry.id, label: entry.label, until: entry.until, ms: entry.ms } : null
  for (const l of undoListeners) l()
}

export function clearSettingsUndo(): void {
  if (!entry) return
  clearTimeout(entry.timer)
  entry = null
  emitUndo()
}

export function recordUndo(label: string, revert: () => void, ms = UNDO_HOLD_MS, now = Date.now()): SettingsUndo {
  if (entry) clearTimeout(entry.timer)
  const id = ++seq
  const timer = setTimeout(() => {
    if (entry?.id !== id) return
    entry = null
    emitUndo()
  }, ms)
  entry = { id, label, until: now + ms, ms, revert, timer }
  emitUndo()
  return shown!
}

export function undoSettings(): SettingsUndo | null {
  const cur = entry
  if (!cur) return null
  clearTimeout(cur.timer)
  entry = null
  emitUndo()
  cur.revert()
  return { id: cur.id, label: cur.label, until: cur.until, ms: cur.ms }
}

export const settingsUndoNow = (): SettingsUndo | null => shown

const subscribeUndo = (l: () => void): (() => void) => {
  undoListeners.add(l)
  return () => undoListeners.delete(l)
}

export const useSettingsUndo = (): SettingsUndo | null => useSyncExternalStore(subscribeUndo, settingsUndoNow)

export function useSettingsHeld(): readonly Held[] {
  const all = useHeld()
  return all.filter((h) => h.id.startsWith(SETTINGS_HOLD_PREFIX))
}

let previewing = false
const previewListeners = new Set<() => void>()

export function setSettingsPreviewing(on: boolean): void {
  if (previewing === on) return
  previewing = on
  for (const l of previewListeners) l()
}

const subscribePreview = (l: () => void): (() => void) => {
  previewListeners.add(l)
  return () => previewListeners.delete(l)
}

export const useSettingsPreviewing = (): boolean => useSyncExternalStore(subscribePreview, () => previewing)
