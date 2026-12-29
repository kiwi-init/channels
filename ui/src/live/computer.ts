import { useEffect, useSyncExternalStore } from "react"

import type { HookRow, HookState } from "@kiwi/core/harnesses.ts"
import type { UpOutcome } from "@kiwi/core/up-outcome.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { store } from "~/live/value"
import type { BackRun, ThisComputer } from "~/model"

export const computer = store<ThisComputer | null>(null)
export const lastRun = store<BackRun>({ at: "idle" })

export const shown = (rows: HookRow[]): ThisComputer["hooks"] =>
  rows.filter((r): r is HookRow & { state: Exclude<HookState, "absent"> } => r.state !== "absent").map((r) => ({ harness: r.harness, label: harnessName(r.harness), state: r.state }))

export function need() {
  const b = bridge()
  if (!b) throw new Error(t("live.computer.desktop.only"))
  return b
}

export const computerNow = computer.get

export async function loadComputer(): Promise<void> {
  const b = bridge()
  if (!b) return
  const [daemon, hooks, line] = await Promise.all([b.daemonStatus(), b.hooks().catch((): HookRow[] => []), b.contextLine().catch(() => null)])
  computer.set({
    kiwi: { running: daemon.running, ...(daemon.version ? { version: daemon.version } : {}) },
    hooks: shown(hooks),
    contextLine: line === null ? null : line === "on",
    back: backPrompt(plan.get()),
    pick: canPickBack(),
    launcher: canSetLauncher(),
    run: lastRun.get(),
  })
}

export function setRun(run: BackRun): void {
  lastRun.set(run)
  const now = computer.get()
  if (now) computer.set({ ...now, run })
}

export function useComputer(): ThisComputer | null {
  useEffect(() => void loadUpPlan().catch(() => {}), [])
  useEffect(() => {
    const again = () => void loadComputer().catch(() => {})
    again()
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [])
  return useSyncExternalStore(computer.subscribe, computer.get)
}

const plan = store<UpOutcome[] | null>(null)

export const upPlanNow = plan.get

export async function loadUpPlan(): Promise<void> {
  const b = bridge()
  if (!b) return
  plan.set(await b.upPlan().catch(() => null))
  const now = computer.get()
  if (now) computer.set({ ...now, back: backPrompt(plan.get()) })
}

export function canPickBack(): boolean {
  const b = bridge()
  return !!b && typeof b.upChoices === "function" && typeof b.bringBackOnly === "function"
}

export function canSetLauncher(): boolean {
  const b = bridge()
  return !!b && typeof b.setLauncher === "function"
}

export type BackPrompt = NonNullable<ThisComputer["back"]>

const APART = new Set(["unsupported", "tool", "unverified", "unknown"])

export function backPrompt(seats: readonly UpOutcome[] | null): BackPrompt | null {
  const before = (seats ?? []).filter((s) => s.before)
  const down = before.filter((s) => s.result === "planned")
  return down.length ? { down, apart: before.filter((s) => s.result === "skipped" && !!s.skip && APART.has(s.skip)) } : null
}
