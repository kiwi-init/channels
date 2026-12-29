import { onScreen, sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"
import { memberName } from "@kiwi/app/format.ts"
import { taskId } from "@kiwi/core/state.ts"
import { stepById } from "@kiwi/core/steps.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { waits } from "~/live/answering"
import { attempt } from "~/live/run"
import { openedRun, whenLandedOrClosed, type Run } from "~/live/store"
import type { Seen } from "~/model"
import { refusedWords } from "~/tasks/round-words"

const known = (on: Seen): OnScreen | undefined => (on === "unseen" ? undefined : on)

export function goneWords(how: "unsent" | "refused", run: Run, id: number, on: Seen): string {
  const task = taskId(id)
  if (on === undefined && run.state.numbered === null) return t("live.run.no.task", { id: task })
  return `${t(how === "unsent" ? "live.decide.unsent" : "live.decide.refused")} ${t("live.decide.now.gone", { task })}`
}

function whyNot(how: "unsent" | "refused", run: Run, id: number, on: Seen, reason = ""): string {
  const task = run.state.tasks.get(id)
  const now = task && onScreen(run.state.numbered, task)
  if (!now) return goneWords(how, run, id, on)
  if (reason && sameOnScreen(now, known(on))) return `${t("live.decide.refused")} ${reason}`
  const step = now.step === undefined ? undefined : stepById(task, now.step)
  const name = task.owner ? memberName(run.state.members.get(task.owner), task.owner) : t("live.decide.nobody")
  return refusedWords(how, { task: taskId(id), name, step: step?.words || (now.step ?? "") }, now, known(on))
}

function unlike(run: Run | null, id: number, on: Seen): string | null {
  const task = run?.state.tasks.get(id)
  const now = run && task && onScreen(run.state.numbered, task)
  if (run && !task && (on !== undefined || run.state.numbered !== null)) return whyNot("unsent", run, id, on)
  return now && !sameOnScreen(now, known(on)) ? whyNot("unsent", run, id, on) : null
}

export function decide(code: string, id: number, on: Seen, what: string, send: () => Promise<void>): boolean {
  const why = unlike(openedRun(code), id, on)
  if (why) announce(t("live.run.failed", { what, why }), "error")
  else attempt(what, send)
  return !why
}

export function unlessChanged(run: Run, id: number, on: Seen): OnScreen | undefined {
  const why = unlike(run, id, on)
  if (why) throw new Error(why)
  return known(on)
}

export async function unlessRefused(code: string, id: number, on: Seen, seq: number): Promise<"taken" | "unknown"> {
  if (!on) return "taken"
  await whenLandedOrClosed(code, seq, waits.land)
  const run = openedRun(code)
  const reason = run?.state.rejected.get(seq)
  if (run && reason !== undefined) throw new Error(whyNot("refused", run, id, on, reason))
  return run ? "taken" : "unknown"
}
