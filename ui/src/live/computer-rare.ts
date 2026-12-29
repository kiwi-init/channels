import "~/i18n/en/live-later"
import type { HookHarness } from "@kiwi/core/harnesses.ts"
import type { LauncherAnswer, UpChoices, UpOutcome, UpPick, UpReport } from "@kiwi/core/up-outcome.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { computer, lastRun, loadUpPlan, need, setRun, shown } from "~/live/computer"
import type { BackRun, Finding } from "~/model"

export async function setHooks(harness: HookHarness, on: boolean): Promise<void> {
  const hooks = shown(await need().setHooks(harness, on ? "on" : "off"))
  const now = computer.get()
  if (now) computer.set({ ...now, hooks })
}

export const checkComputer = (): Promise<Finding[] | null> => need().doctor()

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

export async function setContextLine(on: boolean): Promise<void> {
  const got = await need().setContextLine(on ? "on" : "off")
  if (!got) throw new Error(t("live.computer.not.changed"))
  const now = computer.get()
  if (now) computer.set({ ...now, contextLine: got === "on" })
}
