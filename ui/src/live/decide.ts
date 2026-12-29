import { onScreen, sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"
import { memberName } from "@kiwi/app/format.ts"
import { taskId } from "@kiwi/core/state.ts"
import { stepById } from "@kiwi/core/steps.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { waits } from "~/live/answering"
import { attempt } from "~/live/run"
import { openedRun, whenLandedOrClosed, type Run } from "~/live/store"
import { refusedWords } from "~/tasks/round-words"

export const goneWords = (how: "unsent" | "refused", task: string, on: OnScreen | undefined): string =>
  on ? `${t(how === "unsent" ? "live.decide.unsent" : "live.decide.refused")} ${t("live.decide.now.gone", { task })}` : t("live.run.no.task", { id: task })

function whyNot(how: "unsent" | "refused", run: Run, id: number, on: OnScreen | undefined, reason = ""): string {
  const task = run.state.tasks.get(id)
  const now = task && onScreen(run.state.numbered, task)
  if (!now) return goneWords(how, taskId(id), on)
  if (reason && sameOnScreen(now, on)) return `${t("live.decide.refused")} ${reason}`
  const step = now.step === undefined ? undefined : stepById(task, now.step)
  const name = task.owner ? memberName(run.state.members.get(task.owner), task.owner) : t("live.decide.nobody")
  return refusedWords(how, { task: taskId(id), name, step: step?.words || (now.step ?? "") }, now, on)
}

function unlike(run: Run | null, id: number, on: OnScreen | undefined): string | null {
  const task = run?.state.tasks.get(id)
  const now = run && task && onScreen(run.state.numbered, task)
  if (run && !task && on) return whyNot("unsent", run, id, on)
  return now && !sameOnScreen(now, on) ? whyNot("unsent", run, id, on) : null
}

export function decide(code: string, id: number, on: OnScreen | undefined, what: string, send: () => Promise<void>): boolean {
  const why = unlike(openedRun(code), id, on)
  if (why) announce(t("live.run.failed", { what, why }), "error")
  else attempt(what, send)
  return !why
}

export function unlessChanged(run: Run, id: number, on: OnScreen | undefined): void {
  const why = unlike(run, id, on)
  if (why) throw new Error(why)
}

export async function unlessRefused(code: string, id: number, on: OnScreen | undefined, seq: number): Promise<"taken" | "unknown"> {
  if (!on) return "taken"
  await whenLandedOrClosed(code, seq, waits.land)
  const run = openedRun(code)
  const reason = run?.state.rejected.get(seq)
  if (run && reason !== undefined) throw new Error(whyNot("refused", run, id, on, reason))
  return run ? "taken" : "unknown"
}
