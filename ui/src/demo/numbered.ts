import { sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts"

import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import type { Actions, Channel, Task } from "~/model"
import { commitWords } from "~/tasks/round-words"
import { wrote } from "~/words"

const NEXT_ROUND = "demo:next-round"
const TASK = 14
const COMMITS = ["3f2a91c04be7d15860a9cc21f04d7be9135a6c08", "b81d07e5520c4fa9e6d3718c2a90be44f1675d3e", "c94e6a17d02b58f3a1e07d9c46fb2083e5a71d6b"]

const shownAt = (n: number): OnScreen => ({ seen: 1401, round: n, at: COMMITS[n % COMMITS.length] ?? "" })

const inRound = (task: Task, n: number): Task => ({
  ...task,
  onScreen: shownAt(n),
  rounds: [{ n, by: "pixel", at: task.updatedAt, result: "open" }],
  steps: [
    { id: "s1", words: wrote("Try the icons on a real screen"), by: "jow", state: "current", yours: true },
    { id: "s2", words: wrote("Merge the PR"), by: "pixel", state: "next" },
  ],
})

export const withNumbered = (c: Channel, round = 1): Channel => ({ ...c, tasks: c.tasks.map((task) => (task.id === TASK ? inRound(task, round) : task)) })

export interface NumberedDemo {
  start: () => () => void
  guard: (actions: Actions) => Actions
}

export function numberedDemo(edit: (change: (c: Channel) => Channel) => void): NumberedDemo {
  let round = 1
  const next = () => {
    const now = ++round
    edit((c) => withNumbered(c, now))
  }
  const same = (id: number, on: OnScreen | undefined): boolean => {
    const now = shownAt(round)
    if (id !== TASK || sameOnScreen(now, on)) return true
    announce(t("live.decide.moved.round", { task: `T${id}`, name: "pixel", n: String(round), at: commitWords(now.at) }), "error")
    return false
  }
  return {
    start: () => {
      window.addEventListener(NEXT_ROUND, next)
      return () => window.removeEventListener(NEXT_ROUND, next)
    },
    guard: (a) => ({
      ...a,
      approveTask: (code, id, approve, on, why) => same(id, on) && a.approveTask(code, id, approve, on, why),
      endStep: (code, id, step, on) => same(id, on) && a.endStep(code, id, step, on),
      finishTask: (code, id, on) => same(id, on) && a.finishTask(code, id, on),
      deleteTask: (code, id, on) => same(id, on) && a.deleteTask(code, id, on),
      closeTask: (code, id, why, on) => same(id, on) && a.closeTask(code, id, why, on),
      cancelTask: (code, id, why, on) => same(id, on) && a.cancelTask(code, id, why, on),
    }),
  }
}
