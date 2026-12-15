function authorIn(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("kiwi" in state)) return null
  const k = state.kiwi
  return typeof k === "object" && k !== null && "author" in k && typeof k.author === "string" ? k.author : null
}

export const caretShown =
  (me: string) =>
  (here: number, there: number, state: unknown): boolean =>
    here !== there && authorIn(state) !== me

type Peer = { [field: string]: unknown; user?: { color?: unknown; tone?: string } }

const HEX = /^#[0-9a-fA-F]{6}$/

export const toneOf = (user: { color: string; tone?: string }): string => user.tone ?? user.color

export function tinted(states: Map<number, Peer>): Map<number, Peer> {
  let out: Map<number, Peer> | null = null
  for (const [id, state] of states) {
    const color = state.user?.color
    if (typeof color !== "string" || HEX.test(color)) continue
    out ??= new Map(states)
    out.set(id, { ...state, user: { ...state.user, color: "#000000", tone: color } })
  }
  return out ?? states
}

export const caretAwareness = <A extends { getStates(): Map<number, Peer> }>(awareness: A): A =>
  new Proxy(awareness, { get: (target, key, from) => (key === "getStates" ? () => tinted(target.getStates()) : Reflect.get(target, key, from)) })
