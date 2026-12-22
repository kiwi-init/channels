import { onScreen, sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"
import { memberName } from "@kiwi/app/format.ts"
import { openRound, taskId } from "@kiwi/core/state.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { attempt } from "~/live/run"
import { openedRun, whenLandedOrClosed, type Run } from "~/live/store"

const COMMIT = /^[0-9a-f]{40}$/

function nowWords(run: Run, id: number): string {
  const task = run.state.tasks.get(id)
  if (!task) return t("live.run.no.task", { id: taskId(id) })
  const open = openRound(task)
  const name = task.owner ? memberName(run.state.members.get(task.owner), task.owner) : t("live.decide.nobody")
  if (!open) return t("live.decide.moved", { task: taskId(id), name })
  const at = open.at ? (COMMIT.test(open.at) ? open.at.slice(0, 9) : open.at) : t("live.decide.no.commit")
  return t("live.decide.moved.round", { task: taskId(id), name, n: String(open.n), at })
}

export function decide(code: string, id: number, on: OnScreen | undefined, what: string, send: () => Promise<void>): boolean {
  const run = openedRun(code)
  const task = run?.state.tasks.get(id)
  const now = run && task && onScreen(run.state.numbered, task)
  if (run && now && !sameOnScreen(now, on)) {
    announce(t("live.run.failed", { what, why: nowWords(run, id) }), "error")
    return false
  }
  attempt(what, send)
  return true
}

export async function unlessRefused(code: string, id: number, on: OnScreen | undefined, seq: number): Promise<void> {
  if (!on) return
  await whenLandedOrClosed(code, seq)
  const run = openedRun(code)
  if (run?.state.rejected.has(seq)) throw new Error(nowWords(run, id))
}
