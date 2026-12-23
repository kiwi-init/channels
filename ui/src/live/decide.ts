import { onScreen, sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"
import { memberName } from "@kiwi/app/format.ts"
import { taskId } from "@kiwi/core/state.ts"
import { stepById } from "@kiwi/core/steps.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { attempt } from "~/live/run"
import { openedRun, whenLandedOrClosed, type Run } from "~/live/store"
import { refusedWords } from "~/tasks/round-words"

function whyNot(how: "unsent" | "refused", run: Run, id: number, on: OnScreen | undefined): string {
  const task = run.state.tasks.get(id)
  const now = task && onScreen(run.state.numbered, task)
  if (!now) return t("live.run.no.task", { id: taskId(id) })
  const step = now.step === undefined ? undefined : stepById(task, now.step)
  const name = task.owner ? memberName(run.state.members.get(task.owner), task.owner) : t("live.decide.nobody")
  return refusedWords(how, { task: taskId(id), name, step: step?.words || (now.step ?? "") }, now, on)
}

export function decide(code: string, id: number, on: OnScreen | undefined, what: string, send: () => Promise<void>): boolean {
  const run = openedRun(code)
  const task = run?.state.tasks.get(id)
  const now = run && task && onScreen(run.state.numbered, task)
  if (run && now && !sameOnScreen(now, on)) {
    announce(t("live.run.failed", { what, why: whyNot("unsent", run, id, on) }), "error")
    return false
  }
  attempt(what, send)
  return true
}

export async function unlessRefused(code: string, id: number, on: OnScreen | undefined, seq: number): Promise<void> {
  if (!on) return
  await whenLandedOrClosed(code, seq)
  const run = openedRun(code)
  if (run?.state.rejected.has(seq)) throw new Error(whyNot("refused", run, id, on))
}
