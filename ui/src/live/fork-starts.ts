import { deniedComputer } from "@kiwi/app/forgotten-computers.ts"
import type { JoinRequest } from "@kiwi/core/membership.ts"

const KEY = "kiwi:v2:fork-starts"
const KEEP = 10

type Starts = Record<string, string[]>

let held: Starts = {}

function load(): Starts {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>
    return Object.fromEntries(Object.entries(raw).map(([code, list]) => [code, Array.isArray(list) ? list.filter((n): n is string => typeof n === "string") : []]))
  } catch {
    // Storage off or unreadable: this window only knows the forks it starts.
    return held
  }
}

export function noteFork(code: string, nonce: string): void {
  const next = load()
  next[code] = [...(next[code] ?? []).filter((n) => n !== nonce), nonce].slice(-KEEP)
  held = next
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Storage off or full: this window keeps its own copy.
  }
}

export function forkStarted(r: JoinRequest, code: string, owner: string | null): boolean {
  if (!owner || r.kind !== "agent" || r.invite?.kind !== "live" || r.invite.invite.by !== owner || r.invite.invite.persona) return false
  if (r.computer && (r.computer.revoked || r.computer.forgotten || deniedComputer(r.computer.person, r.computer.pk))) return false
  return (load()[code] ?? []).includes(r.invite.invite.nonce)
}
