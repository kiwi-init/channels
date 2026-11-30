export interface Starting {
  code: string
  nick: string
  pane: string
  harness: string
  at: number
}

const KEY = "mc.starting"
const GRACE_MS = 10_000
const listeners = new Set<() => void>()

const fits = (v: unknown): v is Starting => {
  const s = v as Partial<Starting> | null
  return !!s && typeof s.code === "string" && typeof s.nick === "string" && typeof s.pane === "string" && typeof s.harness === "string" && typeof s.at === "number"
}

function read(): Starting[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]")
    return Array.isArray(v) ? v.filter(fits) : []
  } catch {
    // a saved list that no longer parses starts over empty: the rows come back from the next start
    return []
  }
}

let all: Starting[] = read()

function put(next: Starting[]): void {
  all = next
  localStorage.setItem(KEY, JSON.stringify(next))
  for (const f of listeners) f()
}

export const startingStore = {
  subscribe(f: () => void): () => void {
    listeners.add(f)
    return () => listeners.delete(f)
  },
  get: (): Starting[] => all,
}

export function rememberStarting(s: Omit<Starting, "at">): void {
  put([...all.filter((x) => x.pane !== s.pane), { ...s, at: Date.now() }])
}

export function forgetStarting(pane: string): void {
  if (all.some((x) => x.pane === pane)) put(all.filter((x) => x.pane !== pane))
}

export function settled(list: readonly Starting[], got: readonly { pane: string; seat: unknown }[], now: number): string[] {
  return list
    .filter((s) => {
      const a = got.find((x) => x.pane === s.pane)
      return a ? !!a.seat : now - s.at > GRACE_MS
    })
    .map((s) => s.pane)
}
