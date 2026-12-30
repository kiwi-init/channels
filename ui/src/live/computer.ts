import { useEffect, useSyncExternalStore } from "react"

import type { ComputerSettings, SeatWake } from "@kiwi/core/computer-settings.ts"
import type { HookHarness, HookRow, HookState } from "@kiwi/core/harnesses.ts"
import type { LauncherAnswer, UpChoices, UpOutcome, UpPick, UpReport } from "@kiwi/core/up-outcome.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { askAgain, SOON_MS } from "~/live/paced"
import { store } from "~/live/value"
import type { BackRun, Finding, OldPrivate, OldPrivateGone, ThisComputer } from "~/model"

const computer = store<ThisComputer | null>(null)
const lastRun = store<BackRun>({ at: "idle" })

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
    back: backPrompt(plan.get()),
    pick: canPickBack(),
    launcher: canSetLauncher(),
    run: lastRun.get(),
  })
  return againAfter(daemon)
}

function setRun(run: BackRun): void {
  lastRun.set(run)
  const now = computer.get()
  if (now) computer.set({ ...now, run })
}

export const computerAsking = () => askAgain((again) => (again && computer.get() ? loadKiwi() : loadComputer()))

export function useComputer(): ThisComputer | null {
  useEffect(() => void loadUpPlan().catch(() => {}), [])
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

const plan = store<UpOutcome[] | null>(null)

export const upPlanNow = plan.get

export async function loadUpPlan(): Promise<void> {
  const b = bridge()
  if (!b) return
  plan.set(await b.upPlan().catch(() => null))
  const now = computer.get()
  if (now) computer.set({ ...now, back: backPrompt(plan.get()) })
}

const followDelay = (waited: number): number => (waited < 60_000 ? 2_000 : waited < 15 * 60_000 ? 15_000 : 60_000)

let following = 0

const waitingReports = (outcomes: readonly UpOutcome[]): string[] => outcomes.flatMap((o) => (o.result === "waiting" && o.report ? [o.report] : []))

export function settleReports(outcomes: readonly UpOutcome[], reports: readonly UpReport[]): UpOutcome[] {
  const byId = new Map(reports.map((r) => [r.report, r]))
  return outcomes.map((o) => {
    const r = o.result === "waiting" && o.report ? byId.get(o.report) : undefined
    return r && r.result !== "waiting" ? { ...o, result: r.result, why: r.why, ...(r.place ? { place: r.place } : {}), ...(r.vars ? { vars: r.vars } : {}) } : o
  })
}

function followReports(first: UpOutcome[]): void {
  const b = bridge()
  if (!b || typeof b.upReports !== "function" || !waitingReports(first).length) return
  const mine = ++following
  let waited = 0
  const later = () => {
    const delay = followDelay(waited)
    waited += delay
    setTimeout(() => void tick(), delay)
  }
  let outcomes = first
  const tick = async (): Promise<void> => {
    if (mine !== following) return
    const ids = waitingReports(outcomes)
    if (!ids.length) return
    const got = await b.upReports(ids).catch(() => null)
    if (mine !== following) return
    if (got) {
      const next = settleReports(outcomes, got)
      if (next.some((o, i) => o !== outcomes[i])) {
        outcomes = next
        setRun({ at: "done", outcomes })
        if (!waitingReports(outcomes).length) await loadUpPlan().catch(() => {})
      }
    }
    later()
  }
  later()
}

async function runBack(call: () => Promise<UpOutcome[] | null>): Promise<BackRun> {
  following++
  setRun({ at: "working" })
  const outcomes = await call().catch(() => null)
  const run: BackRun = outcomes ? { at: "done", outcomes } : { at: "no.answer" }
  setRun(run)
  if (outcomes) followReports(outcomes)
  await loadUpPlan().catch(() => {})
  return run
}

export async function bringAgentsBack(): Promise<BackRun> {
  const b = need()
  return runBack(() => b.bringBack())
}

export function canPickBack(): boolean {
  const b = bridge()
  return !!b && typeof b.upChoices === "function" && typeof b.bringBackOnly === "function"
}

export function canSetLauncher(): boolean {
  const b = bridge()
  return !!b && typeof b.setLauncher === "function"
}

export function setSeatLauncher(seat: UpPick, words: string): Promise<LauncherAnswer> {
  return need().setLauncher({ channel: seat.channel, handle: seat.handle }, words)
}

export async function backChoices(): Promise<UpChoices> {
  const got = await need().upChoices()
  if (!got) throw new Error(t("live.computer.back.no.plan"))
  return got
}

export async function bringPickedBack(picks: readonly UpPick[]): Promise<BackRun> {
  if (!picks.length) return lastRun.get()
  const b = need()
  return runBack(() => b.bringBackOnly(picks.map((p) => ({ channel: p.channel, handle: p.handle }))))
}

export type BackPrompt = NonNullable<ThisComputer["back"]>

const APART = new Set(["unsupported", "tool", "unverified", "unknown"])

export function backPrompt(seats: readonly UpOutcome[] | null): BackPrompt | null {
  const before = (seats ?? []).filter((s) => s.before)
  const down = before.filter((s) => s.result === "planned")
  return down.length ? { down, apart: before.filter((s) => s.result === "skipped" && !!s.skip && APART.has(s.skip)) } : null
}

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
