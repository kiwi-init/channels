import { sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"

import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import type { Actions, Channel, Task } from "~/model"
import { refusedWords } from "~/tasks/round-words"
import { wrote } from "~/words"

const NEXT_ROUND = "demo:next-round"
const NEXT_STEP = "demo:next-step"
const TASK = 14
const COMMITS = ["3f2a91c04be7d15860a9cc21f04d7be9135a6c08", "b81d07e5520c4fa9e6d3718c2a90be44f1675d3e", "c94e6a17d02b58f3a1e07d9c46fb2083e5a71d6b"]

const STEPS = ["Try the icons on a real screen", "Write the release note", "Merge the PR"]

interface Now {
  round: number
  step: number
}

const shownAt = (now: Now): OnScreen => ({ seen: 1401, round: now.round, at: COMMITS[now.round % COMMITS.length] ?? "", step: `s${now.step}` })

const at = (task: Task, now: Now): Task => ({
  ...task,
  onScreen: shownAt(now),
  rounds: [{ n: now.round, by: "pixel", at: task.updatedAt, result: "open" }],
  steps: STEPS.map((words, i) => ({
    id: `s${i + 1}`,
    words: wrote(words),
    by: "jow",
    ...(i + 1 < now.step ? { state: "done" as const } : i + 1 > now.step ? { state: "next" as const } : { state: "current" as const, yours: true as const }),
  })),
})

export const withNumbered = (c: Channel, now: Now = { round: 1, step: 1 }): Channel => ({ ...c, tasks: c.tasks.map((task) => (task.id === TASK ? at(task, now) : task)) })

export interface NumberedDemo {
  start: () => () => void
  guard: (actions: Actions) => Actions
}

export function numberedDemo(edit: (change: (c: Channel) => Channel) => void): NumberedDemo {
  let now: Now = { round: 1, step: 1 }
  const next = (change: Partial<Now>) => {
    now = { ...now, ...change }
    const then = now
    edit((c) => withNumbered(c, then))
  }
  const nextRound = () => next({ round: now.round + 1 })
  const nextStep = () => {
    next({ step: now.step + 1 })
    return true
  }
  const same = (id: number, on: OnScreen | undefined): boolean => {
    const shown = shownAt(now)
    if (id !== TASK || sameOnScreen(shown, on)) return true
    const who = { task: `T${id}`, name: "pixel", step: STEPS[now.step - 1] ?? "" }
    announce(t("live.run.failed", { what: t("live.actions.not.changed"), why: refusedWords("unsent", who, shown, on) }), "error")
    return false
  }
  return {
    start: () => {
      window.addEventListener(NEXT_ROUND, nextRound)
      window.addEventListener(NEXT_STEP, nextStep)
      return () => {
        window.removeEventListener(NEXT_ROUND, nextRound)
        window.removeEventListener(NEXT_STEP, nextStep)
      }
    },
    guard: (a) => ({
      ...a,
      approveTask: (code, id, approve, on, why) => same(id, on) && a.approveTask(code, id, approve, on, why),
      endStep: (code, id, step, on) => same(id, on) && (id === TASK ? nextStep() : a.endStep(code, id, step, on)),
      finishTask: (code, id, on) => same(id, on) && a.finishTask(code, id, on),
      deleteTask: (code, id, on) => same(id, on) && a.deleteTask(code, id, on),
      closeTask: (code, id, why, on) => same(id, on) && a.closeTask(code, id, why, on),
      cancelTask: (code, id, why, on) => same(id, on) && a.cancelTask(code, id, why, on),
    }),
  }
}
