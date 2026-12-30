import type { JoinRequest } from "@kiwi/core/membership.ts"

const KEY = "kiwi:v2:spawn-roles"
const KEEP = 20

type Roles = Record<string, string>

let held: Roles = {}

function load(): Roles {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"))
  } catch {
    // Storage off or unreadable: this window only knows the roles it started.
    return held
  }
}

function save(next: Roles): void {
  held = next
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Storage off or full: this window keeps its own copy.
  }
}

export function noteRole(nonce: string, role: string): void {
  const rest = Object.entries(load()).filter(([n]) => n !== nonce)
  save(Object.fromEntries([...rest, [nonce, role]].slice(-KEEP)))
}

const nonceOf = (r: JoinRequest): string | null => (r.invite?.kind === "live" ? r.invite.invite.nonce : null)

export function startedAs(r: JoinRequest): string | null {
  const nonce = nonceOf(r)
  return nonce ? (load()[nonce] ?? null) : null
}

export function forgetRole(r: JoinRequest): void {
  const nonce = nonceOf(r)
  if (!nonce) return
  const next = load()
  if (!(nonce in next)) return
  delete next[nonce]
  save(next)
}
