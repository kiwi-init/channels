import "~/i18n/en/v2"
import type { AgentDoing, StepDoes, StepNow, ToolStep } from "@kiwi/core/agent-session.ts"

import type { AgentState } from "~/agent-state"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { lineOf } from "~/v2/lead-state"
import type { Person } from "~/model"

export interface NowLine {
  text: string
  busy: boolean
  trouble: boolean
  at?: number
}

const FRESH_MS = 10_000

type Tense = "now" | "did"

const WORDS: Record<StepDoes, Record<Tense, { of: Key; bare: Key }>> = {
  run: { now: { of: "v2.step.now.run", bare: "v2.step.now.run.bare" }, did: { of: "v2.step.did.run", bare: "v2.step.did.run.bare" } },
  read: { now: { of: "v2.step.now.read", bare: "v2.step.now.read.bare" }, did: { of: "v2.step.did.read", bare: "v2.step.did.read.bare" } },
  edit: { now: { of: "v2.step.now.edit", bare: "v2.step.now.edit.bare" }, did: { of: "v2.step.did.edit", bare: "v2.step.did.edit.bare" } },
  search: { now: { of: "v2.step.now.search", bare: "v2.step.now.search.bare" }, did: { of: "v2.step.did.search", bare: "v2.step.did.search.bare" } },
  web: { now: { of: "v2.step.now.web", bare: "v2.step.now.web.bare" }, did: { of: "v2.step.did.web", bare: "v2.step.did.web.bare" } },
  fetch: { now: { of: "v2.step.now.fetch", bare: "v2.step.now.fetch.bare" }, did: { of: "v2.step.did.fetch", bare: "v2.step.did.fetch.bare" } },
  agent: { now: { of: "v2.step.now.agent", bare: "v2.step.now.agent.bare" }, did: { of: "v2.step.did.agent", bare: "v2.step.did.agent.bare" } },
  plan: { now: { of: "v2.step.now.plan", bare: "v2.step.now.plan" }, did: { of: "v2.step.did.plan", bare: "v2.step.did.plan" } },
  think: { now: { of: "v2.step.thinking", bare: "v2.step.thinking" }, did: { of: "v2.step.thought", bare: "v2.step.thought" } },
  tool: { now: { of: "v2.step.now.tool", bare: "v2.step.now.tool" }, did: { of: "v2.step.did.tool", bare: "v2.step.did.tool" } },
}

const MESSAGES: readonly [RegExp, Record<Tense, Key>][] = [
  [/^(\S*\/)?(kiwi|channels) (listen|inbox|read|log)\b/, { now: "v2.step.now.listen", did: "v2.step.did.listen" }],
  [/^(\S*\/)?(kiwi|channels) (send|reply|dm|say)\b/, { now: "v2.step.now.send", did: "v2.step.did.send" }],
]

export const aboutMessages = (step: Said): boolean => step.does === "run" && MESSAGES.some(([command]) => command.test(step.about ?? ""))

type Said = Pick<ToolStep, "does" | "tool" | "title" | "about">

export function stepWords(step: Said, tense: Tense): string {
  const about = step.about ?? ""
  if (step.does === "run") {
    const own = MESSAGES.find(([command]) => command.test(about))
    if (own) return t(own[1][tense])
  }
  if (step.title) return step.title
  const words = WORDS[step.does][tense]
  if (step.does === "tool") return t(words.of, { what: step.tool })
  return about ? t(words.of, { what: about }) : t(words.bare)
}

const TOOLS: Record<string, StepDoes> = {
  bash: "run",
  shell: "run",
  exec_command: "run",
  execute: "run",
  read: "read",
  edit: "edit",
  write: "edit",
  apply_patch: "edit",
  grep: "search",
  glob: "search",
  search: "search",
  websearch: "web",
  webfetch: "fetch",
  fetch: "fetch",
  task: "agent",
  agent: "agent",
  todowrite: "plan",
  update_plan: "plan",
  think: "think",
}

const toolWords = (tool: string): string => stepWords({ does: TOOLS[tool.toLowerCase()] ?? "tool", tool: tool.replace(/^mcp__.+?__/, "") }, "now")

function workWords(step: StepNow | null, now: number): string {
  if (step?.kind !== "tool") return t("v2.step.thinking")
  if (step.state === "running") return stepWords(step, "now")
  return now - (step.ended ?? step.at) < FRESH_MS ? stepWords(step, "did") : t("v2.step.thinking")
}

const QUIET: ReadonlySet<AgentState["kind"]> = new Set(["working", "waiting", "command", "unsure", "listening", "asleep"])

export function busySince(person: Pick<Person, "activity">, doing: AgentDoing | undefined): number | undefined {
  return doing ? (doing.step?.kind === "tool" ? (doing.step.state === "running" ? doing.step.at : (doing.step.ended ?? doing.step.at)) : doing.step?.at) : person.activity?.since
}

export function nowLine(state: AgentState, person: Pick<Person, "activity">, doing: AgentDoing | undefined, now: number): NowLine {
  const busy = QUIET.has(state.kind) && (doing ? doing.working : state.kind === "working")
  const trouble = lineOf(state).tone === "trouble"
  if (busy) {
    const tool = person.activity?.tool
    const since = busySince(person, doing)
    return { text: doing ? workWords(doing.step, now) : tool ? toolWords(tool) : t("v2.step.thinking"), busy: true, trouble, ...(since ? { at: since } : {}) }
  }
  const at = doing?.step?.at ?? person.activity?.since
  const last = at ? { at } : {}
  switch (state.kind) {
    case "command": {
      const command = person.activity?.command
      return { text: command?.kind === "waits" ? t("v2.step.background", { what: command.what }) : state.text, busy: false, trouble, ...last }
    }
    case "waiting":
      return { text: t("v2.step.waiting"), busy: false, trouble, ...last }
    case "working":
    case "unsure":
    case "listening":
    case "asleep":
      return state.kind === "unsure" && !doing ? { text: lineOf(state).word, busy: false, trouble } : { text: t("v2.step.idle"), busy: false, trouble, ...last }
    default:
      return { text: lineOf(state).word, busy: false, trouble }
  }
}
