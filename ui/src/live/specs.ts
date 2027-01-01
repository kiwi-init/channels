import { type AgentState, isDown } from "~/agent-state"
import { askWords, changedSinceApproval, freeAgents, judgesSpec, specPlanner, specQueue, specStage, specTasks, specTitle, type ChannelState } from "@kiwi/core/state.ts"
import type { Spec, SpecAsk } from "~/model"
import { wrote } from "~/words"

export function specsOf(state: ChannelState, me: string): Spec[] {
  const queue = specQueue(state).map((s) => s.ask)
  return [...state.specs.values()]
    .filter((s) => !s.titleOnly)
    .sort((a, b) => a.ask - b.ask)
    .map((s): Spec => {
      const head = state.askHeads.get(s.ask)
      const words = head ? askWords(state, head, me) : null
      const place = queue.indexOf(s.ask) + 1
      const planner = specPlanner(state, s.ask)
      const result =
        s.result && s.result.verdict !== "back"
          ? { verdict: s.result.verdict, by: s.result.by, at: s.result.at, ...(s.result.note ? { note: wrote(s.result.note) } : {}), ...(s.result.auto ? { auto: true as const } : {}) }
          : undefined
      return {
        ask: s.ask,
        born: s.started.seq,
        title: wrote(specTitle(s)),
        words: words === null ? null : wrote(words),
        by: head?.by ?? s.started.by,
        at: head?.at ?? s.started.at,
        text: wrote(s.text),
        v: s.v,
        edited: { by: s.by, at: s.at },
        edits: s.edits,
        editors: [...s.editors],
        stage: specStage(state, s),
        ...(s.ready?.v === s.v ? { ready: { by: s.ready.by, at: s.ready.at, v: s.ready.v } } : {}),
        ...(s.approved ? { approved: { by: s.approved.by, at: s.approved.at, v: s.approved.v, text: wrote(s.approved.text) } } : {}),
        ...(changedSinceApproval(s) ? { changed: true as const } : {}),
        ...(result ? { result } : {}),
        backs: s.backs.map((b) => ({ by: b.by, at: b.at, note: wrote(b.note) })),
        tasks: specTasks(state, s.ask).map((t) => t.id),
        ...(planner ? { planner } : {}),
        ...(place > 0 ? { queue: place } : {}),
        ...(head && judgesSpec(state.members, head, me) ? { canJudge: true as const } : {}),
      }
    })
}

export function freeOf(state: ChannelState, agents: ReadonlyMap<string, AgentState>): string[] {
  return freeAgents(state, (name) => {
    const agent = agents.get(name)
    return !!agent && !isDown(agent) && agent.kind !== "starting"
  })
}

export function specAsksOf(specs: readonly Spec[]): SpecAsk[] {
  return specs.flatMap((s): SpecAsk[] => {
    if (!s.canJudge || s.result) return []
    if (s.stage === "draft" && s.ready) return [{ kind: "spec", id: `spec:${s.ask}:approve:${s.v}`, at: s.edited.at, ask: s.ask, why: "approve" }]
    if (s.stage === "delivered") return [{ kind: "spec", id: `spec:${s.ask}:result`, at: s.edited.at, ask: s.ask, why: "result" }]
    if (s.changed && s.ready) return [{ kind: "spec", id: `spec:${s.ask}:changed:${s.v}`, at: s.edited.at, ask: s.ask, why: "changed" }]
    return []
  })
}
