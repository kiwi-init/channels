import { announce } from "~/kit/toasts"
import type { Channel } from "~/model"
import { wordsRaw, wrote } from "~/words"

type Part =
  | { kind: "fact"; code: string; by: string; key: string; value: string | null }
  | { kind: "goal"; code: string; text: string }
  | { kind: "task"; code: string; task: number; detail: string }
  | { kind: "message"; code: string; was: string; text: string }

let passing = Infinity
let held: Promise<void> | null = null
let free = () => {}

export async function demoSave(run: () => void): Promise<boolean> {
  if (held) await held
  if (passing-- <= 0) {
    announce("The relay returned 503", "error")
    return false
  }
  run()
  return true
}

export const withFact = (c: Channel, key: string, value: string | null, by: string): Channel => {
  const rest = (c.facts ?? []).filter((f) => f.key !== key)
  return { ...c, facts: value === null ? rest : [...rest, { key, value, by, at: Date.now() }] }
}

export function changedBySomeone(c: Channel, part: Part): Channel {
  if (part.kind === "fact") return withFact(c, part.key, part.value, part.by)
  if (part.kind === "goal") return { ...c, goal: part.text || undefined }
  if (part.kind === "message") return { ...c, messages: c.messages.map((m) => (wordsRaw(m.text) === part.was ? { ...m, text: wrote(part.text), edited: Date.now() } : m)) }
  return { ...c, tasks: c.tasks.map((t) => (t.id === part.task ? { ...t, detail: wrote(part.detail) } : t)) }
}

export function playedBySomeone(play: (part: Part) => void): () => void {
  const refuse = (e: Event) => {
    const after: unknown = e instanceof CustomEvent ? e.detail : false
    passing = after === true ? 0 : typeof after === "number" ? after : Infinity
  }
  const hold = (e: Event) => {
    free()
    held = e instanceof CustomEvent && e.detail === true ? new Promise((done) => (free = done)) : null
  }
  const someone = (e: Event) => {
    if (e instanceof CustomEvent) play(e.detail)
  }
  window.addEventListener("demo:refuse-saves", refuse)
  window.addEventListener("demo:hold-saves", hold)
  window.addEventListener("demo:someone", someone)
  return () => {
    window.removeEventListener("demo:refuse-saves", refuse)
    window.removeEventListener("demo:hold-saves", hold)
    window.removeEventListener("demo:someone", someone)
  }
}
