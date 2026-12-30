import { useSyncExternalStore } from "react"

import { haptic } from "~/kit/haptic"
import type { Account, Actions, Computer, Device, KeptAgent, LaunchedAgent, ThisComputer } from "~/model"
import { hold, undoable, useHeld, type Held } from "~/v2/held"

const SETTINGS_HOLD_PREFIX = "settings:"

export const settingsHoldId = (kind: string, key = ""): string => (key ? `${SETTINGS_HOLD_PREFIX}${kind}:${key}` : `${SETTINGS_HOLD_PREFIX}${kind}`)

export function holdShownInline(id: string, section: string): boolean {
  if (section === "account") return id === settingsHoldId("unlink-github")
  if (section === "computers") return id.startsWith(`${SETTINGS_HOLD_PREFIX}forget-device:`) || id.startsWith(`${SETTINGS_HOLD_PREFIX}forget-computer:`)
  if (section === "agents") return id.startsWith(`${SETTINGS_HOLD_PREFIX}hook-remove:`)
  return false
}

export const SETTINGS_CHANGE = settingsHoldId("change")

export const isDestructive = (id: string): boolean => id.startsWith(SETTINGS_HOLD_PREFIX) && id !== SETTINGS_CHANGE

export const changeUndoable = (label: string, revert: () => void): void => undoable(SETTINGS_CHANGE, label, revert)

const landed = (run: () => void) => (): void => {
  haptic("generic")
  run()
}

export const keptAgents = (agents: readonly LaunchedAgent[]): KeptAgent[] => agents.map(({ code, pk, from }) => ({ code, pk, from }))

export function holdForgetDevice(actions: Pick<Actions, "forgetDevice">, label: string, d: Device, runner: Device | null, keep?: readonly LaunchedAgent[]): string {
  const id = settingsHoldId("forget-device", d.id)
  const ids = [...(runner ? [runner.id] : []), d.id]
  hold(
    id,
    label,
    landed(() => actions.forgetDevice(ids, keep && keptAgents(keep)))
  )
  return id
}

export function holdForgetComputer(actions: Pick<Actions, "forgetComputer">, label: string, c: Computer): string {
  const id = settingsHoldId("forget-computer", c.id)
  hold(
    id,
    label,
    landed(() => actions.forgetComputer(c.id))
  )
  return id
}

export const canUnlink = (account: Pick<Account, "github" | "githubSignIn">): boolean => !!account.github && account.githubSignIn === "no"

export function holdUnlink(actions: Pick<Actions, "unlinkGithub">, label: string): string {
  const id = settingsHoldId("unlink-github")
  hold(
    id,
    label,
    landed(() => actions.unlinkGithub())
  )
  return id
}

export function holdRemoveHooks(harness: string, label: string, remove: () => void): string {
  const id = settingsHoldId("hook-remove", harness)
  hold(id, label, landed(remove))
  return id
}

export function holdDeletePersonality(actions: Pick<Actions, "deletePersonality">, label: string, personality: string): string {
  const id = settingsHoldId("personality-delete", personality)
  hold(
    id,
    label,
    landed(() => actions.deletePersonality(personality))
  )
  return id
}

export const DAY_MS = 86_400_000
const RENEW_WITHIN_MS = 14 * DAY_MS

export const deviceDue = (until: number, now = Date.now()): boolean => until - now < RENEW_WITHIN_MS

export const runnerOf = (devices: readonly Device[], d: Device): Device | null => devices.find((x) => x.as === "computer" && x.app === d.id) ?? null

const FORGET_DEVICE = `${SETTINGS_HOLD_PREFIX}forget-device:`

export function forgettingDevices(held: readonly Held[]): ReadonlySet<string> {
  return new Set(held.flatMap((h) => (h.id.startsWith(FORGET_DEVICE) ? [h.id.slice(FORGET_DEVICE.length)] : [])))
}

export function dueDevices(devices: readonly Device[], now = Date.now(), forgetting: ReadonlySet<string> = new Set()): { rows: string[]; ids: string[] } {
  const rows: string[] = []
  const ids: string[] = []
  for (const d of devices) {
    if (d.app && devices.some((x) => x.id === d.app)) continue
    if (forgetting.has(d.id)) continue
    const runner = runnerOf(devices, d)
    const renew = [d, runner].flatMap((x) => (x && deviceDue(x.until, now) ? [x.id] : []))
    if (renew.length) {
      rows.push(d.id)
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

export function settingsBadges(account: Account | null, computer: ThisComputer | null, now = Date.now(), held: readonly Held[] = []): SettingsBadges {
  const computers = dueDevices(account?.devices ?? [], now, forgettingDevices(held)).rows.length
  const agents = outdatedHooks(computer?.hooks ?? []).length
  const update = account?.update
  const about = update && (update.ready || update.state === "available") ? 1 : 0
  return { computers, agents, about }
}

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
