import { keeper } from "~/v2/kept-words"

export interface Part {
  key: string
  text: string | null
  once?: true
}

export interface Wrote {
  text: string | null
  was: string | null
}

export interface NewRole {
  text: string
  named: string | null
  begun?: { name: string; wrote: ReadonlyMap<string, Wrote> }
  saving?: object
}

export interface Facts {
  now: (key: string) => string | null | undefined
  seen: (key: string, text: string | null) => Promise<boolean>
  put: (key: string, text: string | null) => Promise<boolean>
}

export const NEW_ROLE = "role"
export const newRoles = keeper<NewRole>()

const leftBy = (mine: Wrote | undefined): string | null => mine?.text ?? null

export function theirs({ key, text, once }: Part, now: string | null, wrote: ReadonlyMap<string, Wrote>): boolean {
  if (text === null || now === text || now === leftBy(wrote.get(key))) return false
  return !once || now === null
}

type Step = "skip" | "stop" | "write"

function stepFor({ text, once }: Part, now: string | null | undefined, mine: Wrote | undefined, shown: string | null | undefined): Step {
  if (now === undefined) return "stop"
  if (once && now !== null) return mine ? "skip" : "stop"
  if (text === null) return now !== null && now === leftBy(mine) ? "write" : "skip"
  if (now === text) return "skip"
  return now === (shown === undefined ? leftBy(mine) : shown) ? "write" : "stop"
}

export async function saveRole(code: string, { text, named, begun }: NewRole, name: string, parts: readonly Part[], facts: Facts): Promise<ReadonlyMap<string, Wrote> | null> {
  const saving = {}
  const shown = new Map(begun ? parts.map((p) => [p.key, facts.now(p.key)]) : [])
  const wrote = new Map(begun?.wrote)
  const mine = () => newRoles.get(code, NEW_ROLE)?.saving === saving
  const stop = () => {
    newRoles.keep(code, NEW_ROLE, { text, named, ...(wrote.size ? { begun: { name, wrote } } : {}) })
    return null
  }
  newRoles.keep(code, NEW_ROLE, { text, named, begun: { name, wrote }, saving })
  let last: Part | null = null
  for (const part of parts) {
    if (last && !(await facts.seen(last.key, last.text))) return mine() ? stop() : null
    if (!mine()) return null
    last = null
    const now = facts.now(part.key)
    const before = wrote.get(part.key)
    const step = stepFor(part, now, before, shown.get(part.key))
    if (step === "stop") return stop()
    if (step === "skip") continue
    const ok = await facts.put(part.key, part.text)
    if (!mine()) return null
    if (!ok) return stop()
    wrote.set(part.key, { text: part.text, was: before && now === before.text ? before.was : (now ?? null) })
    last = part
  }
  const shows = !last || (await facts.seen(last.key, last.text))
  if (!mine()) return null
  newRoles.drop(code, NEW_ROLE)
  return shows ? wrote : new Map()
}
