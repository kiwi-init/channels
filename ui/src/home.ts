import "~/i18n/en/v2"
import "~/i18n/en/live-view"
import "~/i18n/en/live-later"
import { crewOf, type Crew } from "~/crew"
import { liveOf, restOf } from "~/doing"
import { targetWords } from "~/tasks/round-words"
import type { Ask, Channel, HomeAct, HomeAgent, HomeAsk, HomeChannel } from "~/model"
import { nickname } from "~/names"
import { openAsks } from "~/needs/open"
import { nowOf, stageWords } from "~/now"
import { wordsPlain, wordsRaw } from "~/words"
import { t } from "~/i18n/i18n"
import { cutText } from "~/kit/cut-text"

const CLIP = 280
const QUESTION_CLIP = 1200
const OPTIONS_SHOWN = 4

type Source = Pick<Channel, "code" | "title" | "lead" | "people" | "asks" | "specs" | "tasks" | "nicknames" | "loading" | "behind" | "facts" | "turns">

function clip(text: string, max = CLIP): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= max ? line : `${cutText(line, max - 1).trimEnd()}…`
}

export function lineOf(c: Source, a: Ask): { what: string; text: string; act: HomeAct } {
  switch (a.kind) {
    case "question": {
      const plain = !a.openToAll && !a.irreversible && !a.step && !a.handoff && a.options.length > 0 && a.options.length <= OPTIONS_SHOWN
      const options = a.options.map((o) => ({ shown: wordsPlain(o, c.nicknames), answer: wordsRaw(o) }))
      return { what: t("live.home.asks", { who: nickname(c, a.from) }), text: clip(wordsPlain(a.text, c.nicknames), QUESTION_CLIP), act: plain ? { kind: "options", options } : { kind: "open" } }
    }
    case "permission":
      return { what: `${nickname(c, a.from)} ${a.title}`, text: clip(a.summary || a.code), act: a.canAllow ? { kind: "allow" } : { kind: "open" } }
    case "join":
      return { what: t("live.home.wants.to.join"), text: a.name, act: { kind: "open" } }
    case "review": {
      const task = c.tasks.find((t) => t.id === a.task)
      return {
        what: [t("live.home.review", { id: String(a.task) }), targetWords(task?.onScreen, task?.owner ? nickname(c, task.owner) : null)].filter(Boolean).join(" · "),
        text: clip(task ? wordsPlain(task.title, c.nicknames) : `T${a.task}`),
        act: task ? { kind: "approve-task", task: a.task, ...(task.onScreen ? { on: task.onScreen } : {}) } : { kind: "open" },
      }
    }
    case "quiet": {
      const task = c.tasks.find((t) => t.id === a.task)
      return { what: t("live.home.quiet", { id: String(a.task), who: nickname(c, a.from) }), text: clip(task ? wordsPlain(task.title, c.nicknames) : `T${a.task}`), act: { kind: "open" } }
    }
    case "spec": {
      const spec = c.specs?.find((s) => s.ask === a.ask)
      const ask = String(a.ask)
      const text = clip(spec ? wordsPlain(spec.title, c.nicknames) : t("live.home.spec", { ask }))
      if (a.why === "result") return { what: t("live.home.spec.done", { ask }), text, act: { kind: "open" } }
      if (a.why === "changed")
        return { what: t("live.home.spec.changed", { ask }), text, act: spec ? { kind: "approve-spec", spec: { ask: spec.ask, born: spec.born, text: spec.text } } : { kind: "open" } }
      return { what: t("live.home.spec.approve", { ask }), text, act: spec ? { kind: "approve-spec", spec: { ask: spec.ask, born: spec.born, text: spec.text } } : { kind: "open" } }
    }
  }
}

const AGENT_ORDER: Record<HomeAgent["state"], number> = { working: 0, waiting: 1, idle: 2, deaf: 3, stopped: 4, away: 5 }

function agentOf(c: Source, { person: p, state }: Crew["agents"][number]): HomeAgent {
  const live = liveOf(p)
  const task = c.tasks
    .filter((t) => t.owner === p.name && !t.archived && !t.cancelled && (t.status === "doing" || t.status === "review" || t.status === "waiting"))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return {
    name: p.name,
    nick: nickname(c, p.name),
    person: p,
    state,
    doing: state === "away" ? t("doing.offline") : state === "deaf" ? t("doing.deaf.short") : state === "stopped" ? t("v2.agents.stopped") : (live?.text ?? restOf(p)),
    ...(live?.since ? { since: live.since } : {}),
    task: task ? { id: task.id, title: wordsPlain(task.title, c.nicknames) } : null,
  }
}

export function homeOf(c: Source): HomeChannel {
  const asks = openAsks(c)
    .sort((a, b) => a.at - b.at)
    .map((a): HomeAsk => ({ id: a.id, at: a.at, ...lineOf(c, a) }))
  const crew = crewOf(c)
  const agents = crew.agents.map((a) => agentOf(c, a)).sort((a, b) => AGENT_ORDER[a.state] - AGENT_ORDER[b.state] || a.nick.localeCompare(b.nick))
  const now = nowOf({ tasks: c.tasks })
  return {
    code: c.code,
    title: c.title,
    lead: crew.lead,
    leadName: crew.leadName,
    asks,
    doneToday: now.doneCount,
    red: c.tasks.filter((t) => !t.archived && !t.cancelled && t.status !== "done" && stageWords(t).red).length,
    agents,
    ...(c.loading ? { loading: true as const } : {}),
    ...(c.behind ? { behind: true as const } : {}),
  }
}

export function takeTurns<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = []
  const longest = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < longest; i++) out.push(...lists.flatMap((l) => l.slice(i, i + 1)))
  return out
}
