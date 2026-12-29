import { useEffect, useSyncExternalStore } from "react"

import { deniedComputer } from "@kiwi/app/forgotten-computers.ts"
import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { store } from "~/live/value"

const LEAD_PRESET = "lead"
const KEY = "kiwi:v2:lead-starts"
const KEEP = 5

export interface LeadStart {
  id: string
  at: number
  nonce?: string
  cancelled?: true
}

type Starts = ReadonlyMap<string, readonly LeadStart[]>

const one = (s: unknown): LeadStart | null => {
  const x = s as Partial<LeadStart> | null
  if (typeof x?.id !== "string" || typeof x.at !== "number") return null
  return { id: x.id, at: x.at, ...(typeof x.nonce === "string" ? { nonce: x.nonce } : {}), ...(x.cancelled === true ? { cancelled: true as const } : {}) }
}

let held: Starts | null = null

function load(): Starts {
  if (held) return held
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>
    return new Map(
      Object.entries(raw).flatMap(([code, list]) => {
        const kept = Array.isArray(list) ? list.flatMap((s) => one(s) ?? []) : []
        return kept.length ? [[code, kept] as const] : []
      })
    )
  } catch {
    // Storage off or unreadable: this window only knows the starts it makes.
    return leadStarts.get()
  }
}

const leadStarts = store<Starts>(new Map())
leadStarts.set(load())

if (typeof window !== "undefined") window.addEventListener("storage", (e) => e.key === KEY && leadStarts.set(load()))

function change(code: string, edit: (list: readonly LeadStart[]) => readonly LeadStart[]): void {
  const next = new Map(load())
  const list = edit(next.get(code) ?? [])
  if (list.length) next.set(code, list.slice(-KEEP))
  else next.delete(code)
  leadStarts.set(next)
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(next)))
    held = null
  } catch {
    // Storage off or full: this window keeps its own copy, so the next change doesn't read the stale one back.
    held = next
  }
}

export function noteStart(code: string, id: string, at = Date.now()): void {
  change(code, (list) => [...list.map((s) => ({ ...s, cancelled: true as const })), { id, at }])
}

export function noteNonce(code: string, id: string, nonce: string): void {
  change(code, (list) => list.map((s) => (s.id === id ? { ...s, nonce } : s)))
}

export function dropStart(code: string, id: string): void {
  change(code, (list) => list.filter((s) => s.id !== id))
}

export function cancelStarts(code: string): void {
  change(code, (list) => list.map((s) => ({ ...s, cancelled: true as const })))
}

export function forgetStarts(code: string): void {
  if (leadStarts.get().has(code) || load().has(code)) change(code, () => [])
}

export function startsOf(code: string): readonly LeadStart[] {
  return leadStarts.get().get(code) ?? []
}

export const liveStart = (code: string, id: string): boolean => startsOf(code).some((s) => s.id === id && !s.cancelled)

export const pendingSince = (starts: readonly LeadStart[] | undefined): number | undefined => starts?.filter((s) => !s.cancelled).at(-1)?.at

export function usePendingStart(code: string, lead: string | null, rosterIn: boolean): number | undefined {
  const since = pendingSince(useSyncExternalStore(leadStarts.subscribe, leadStarts.get).get(code))
  const over = rosterIn && lead !== null && since !== undefined
  useEffect(() => {
    if (over) cancelStarts(code)
  }, [over, code])
  return lead === null ? since : undefined
}

export function ownerKey(roster: readonly Pick<Member, "owner" | "pk">[]): string | null {
  return roster.find((m) => m.owner)?.pk ?? null
}

const startOf = (r: JoinRequest, starts: readonly LeadStart[]): number => starts.findIndex((s) => r.invite?.kind === "live" && !!s.nonce && s.nonce === r.invite.invite.nonce)

export function startingLead(r: JoinRequest, owner: string | null, starts: readonly LeadStart[]): boolean {
  if (!owner || r.kind !== "agent" || r.invite?.kind !== "live") return false
  const invite = r.invite.invite
  if (invite.by !== owner || invite.persona?.id !== LEAD_PRESET || startOf(r, starts) < 0) return false
  return !r.computer?.revoked && !r.computer?.forgotten && !(r.computer && deniedComputer(r.computer.person, r.computer.pk))
}

export interface LeadPass {
  admit: JoinRequest | null
  deny: JoinRequest[]
}

export function leadPass(requests: readonly JoinRequest[], owner: string | null, lead: string | null, starts: readonly LeadStart[]): LeadPass {
  const ours = requests.filter((r) => startingLead(r, owner, starts))
  const open = lead ? [] : ours.filter((r) => !starts[startOf(r, starts)]?.cancelled)
  const newest = open.reduce<JoinRequest | null>((best, r) => (!best || startOf(r, starts) > startOf(best, starts) ? r : best), null)
  return { admit: newest, deny: ours.filter((r) => r !== newest) }
}
