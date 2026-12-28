import type { Channel, Person } from "../model.ts"
import { nicknamesOf, toldApart } from "../names.ts"

const AUDITORS: Readonly<Record<string, string>> = { win: "gpt-6.3-astra", pixel: "claude-opus-5-6", flint: "gemini-3.1-pro" }

export function withTwins(c: Channel): Channel {
  const people = c.people.map((p): Person => (AUDITORS[p.name] ? { ...p, display: "Auditor", model: AUDITORS[p.name]! } : p))
  const called = toldApart(people.filter((p) => p.kind === "agent").map((p) => ({ ...p, from: p.joined, until: Infinity })))
  const named = people.map((p) => ({ ...p, ...(called.has(p.name) ? { called: called.get(p.name)! } : {}) }))
  return { ...c, people: named, nicknames: nicknamesOf([...named, ...(c.former ?? [])]) }
}
