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

const same = (now: OnScreen, on: Seen): boolean => on !== "unseen" && sameOnScreen(now, on)

export function goneWords(how: "unsent" | "refused", run: Run, id: number, on: Seen): string {
  const task = taskId(id)
  if (on === undefined && run.state.numbered === null) return t("live.run.no.task", { id: task })
  return `${t(how === "unsent" ? "live.decide.unsent" : "live.decide.refused")} ${t("live.decide.now.gone", { task })}`
}

function whyNot(how: "unsent" | "refused", run: Run, id: number, on: Seen, reason = ""): string {
  const task = run.state.tasks.get(id)
  if (!task) return goneWords(how, run, id, on)
  const now = onScreen(run.state.numbered, task)
  if (reason && (!now || same(now, on))) return `${t("live.decide.refused")} ${reason}`
  if (!now) return [t("live.decide.unsent"), t("live.decide.now.new", { task: taskId(id) }), t("live.decide.again")].join(" ")
  const step = now.step === undefined ? undefined : stepById(task, now.step)
  const name = task.owner ? memberName(run.state.members.get(task.owner), task.owner) : t("live.decide.nobody")
  return refusedWords(how, { task: taskId(id), name, step: step?.words || (now.step ?? "") }, now, on)
}

function unlike(run: Run | null, id: number, on: Seen): string | null {
  const task = run?.state.tasks.get(id)
  if (!run) return null
  if (!task) return on !== undefined || run.state.numbered !== null ? whyNot("unsent", run, id, on) : null
  const now = onScreen(run.state.numbered, task)
  return on === "unseen" || (now && !same(now, on)) ? whyNot("unsent", run, id, on) : null
}

export function decide(code: string, id: number, on: Seen, what: string, send: () => Promise<void>): boolean {
  const why = unlike(openedRun(code), id, on)
  if (why) announce(t("live.run.failed", { what, why }), "error")
  else attempt(what, send)
  return !why
}

export function unlessChanged(run: Run, id: number, on: Seen): OnScreen | undefined {
  const why = unlike(run, id, on)
  if (why || on === "unseen") throw new Error(why ?? whyNot("unsent", run, id, on))
  return on
}

export async function unlessRefused(code: string, id: number, on: Seen, seq: number): Promise<"taken" | "unknown"> {
  await whenLandedOrClosed(code, seq, waits.land)
  const run = openedRun(code)
  if (!run || (run.messages.at(-1)?.seq ?? 0) < seq) return "unknown"
  const reason = run.state.rejected.get(seq)
  if (reason !== undefined) throw new Error(whyNot("refused", run, id, on, reason))
  return "taken"
}
