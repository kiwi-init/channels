import { useEffect, useSyncExternalStore } from "react"

import type { ComputerSettings, SeatWake } from "@kiwi/core/computer-settings.ts"
import type { HookHarness, HookRow, HookState } from "@kiwi/core/harnesses.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { askAgain, SOON_MS } from "~/live/paced"
import { store } from "~/live/value"
import type { Finding, OldPrivate, OldPrivateGone, ThisComputer } from "~/model"

const computer = store<ThisComputer | null>(null)

const shown = (rows: HookRow[]): ThisComputer["hooks"] =>
  rows.filter((r): r is HookRow & { state: Exclude<HookState, "absent"> } => r.state !== "absent").map((r) => ({ harness: r.harness, label: harnessName(r.harness), state: r.state }))

function need() {
  const b = bridge()
  if (!b) throw new Error(t("live.computer.desktop.only"))
  return b
}

export const computerNow = computer.get

type Kiwi = ThisComputer["kiwi"]
type Status = Awaited<ReturnType<KiwiBridge["daemonStatus"]>>

const started = (version: string | undefined): Kiwi => ({ at: "running", ...(version ? { version } : {}) })

function kiwiOf(s: Status): Kiwi {
  switch (s.kind) {
    case "running":
      return started(s.version)
    case "stopped":
      return { at: "stopped" }
    case "slow": {
      const was = computer.get()?.kiwi
      return was?.at === "running" ? was : { at: "unknown" }
    }
    case undefined:
      return s.running ? started(s.version) : { at: "stopped" }
    default:
      s satisfies never
      return { at: "unknown" }
  }
}

const againAfter = (s: Status): number | null => (s.kind === "slow" ? SOON_MS : null)

export async function loadKiwi(): Promise<number | null> {
  const b = bridge()
  if (!b) return null
  const status = await b.daemonStatus()
  const now = computer.get()
  if (now) computer.set({ ...now, kiwi: kiwiOf(status) })
  return againAfter(status)
}

export async function loadComputer(): Promise<number | null> {
  const b = bridge()
  if (!b) return null
  const [daemon, hooks, line] = await Promise.all([b.daemonStatus(), b.hooks().catch((): HookRow[] => []), b.contextLine().catch(() => null)])
  computer.set({
    kiwi: kiwiOf(daemon),
    hooks: shown(hooks),
    contextLine: line === null ? null : line === "on",
  })
  return againAfter(daemon)
}

export const computerAsking = () => askAgain((again) => (again && computer.get() ? loadKiwi() : loadComputer()))

export function useComputer(): ThisComputer | null {
  useEffect(() => {
    const asking = computerAsking()
    asking.load()
    window.addEventListener("focus", asking.load)
    return () => {
      asking.stop()
      window.removeEventListener("focus", asking.load)
    }
  }, [])
  return useSyncExternalStore(computer.subscribe, computer.get)
}

export async function setHooks(harness: HookHarness, on: boolean): Promise<void> {
  const hooks = shown(await need().setHooks(harness, on ? "on" : "off"))
  const now = computer.get()
  if (now) computer.set({ ...now, hooks })
}

export const checkComputer = (): Promise<Finding[] | null> => need().doctor()

export async function oldPrivate(): Promise<OldPrivate | null> {
  const b = bridge()
  return b && typeof b.oldPrivate === "function" ? b.oldPrivate() : null
}

export const deleteOldPrivate = (mark: string): Promise<OldPrivateGone> => need().deleteOldPrivate(mark)

export async function setContextLine(on: boolean): Promise<void> {
  const got = await need().setContextLine(on ? "on" : "off")
  if (!got) throw new Error(t("live.computer.not.changed"))
  const now = computer.get()
  if (now) computer.set({ ...now, contextLine: got === "on" })
}

const HOOK: Record<Exclude<HookState, "absent">, Key> = {
  installed: "live.computer.hook.installed",
  partial: "live.computer.hook.partial",
  outdated: "live.computer.hook.outdated",
  missing: "live.computer.hook.missing",
  off: "live.computer.hook.off",
}
const WAKE: Record<SeatWake, Key> = { on: "live.computer.wake.on", off: "live.computer.wake.off", webhook: "live.computer.wake.webhook" }

function settingsLines(s: ComputerSettings): [string, string[]][] {
  const hooks = s.hooks.flatMap((h) => (h.state === "absent" ? [] : [t("live.computer.hook.line", { harness: harnessName(h.harness), state: t(HOOK[h.state]) })]))
  return [
    [t("live.computer.hooks"), hooks.length ? hooks : [t("live.computer.none")]],
    [
      t("live.computer.agents"),
      s.seats.length ? s.seats.map((seat) => t("live.computer.seat", { agent: seat.agent, channel: seat.channel, wake: t(WAKE[seat.wake]) })) : [t("live.computer.none.yet")],
    ],
  ]
}

export async function computerSettings(id: string): Promise<[string, string[]][]> {
  const got = await need().settingsOn(id)
  if (!got.ok) throw Object.assign(new Error(got.detail), got.why ? { why: got.why } : {})
  return settingsLines(got.value)
}
